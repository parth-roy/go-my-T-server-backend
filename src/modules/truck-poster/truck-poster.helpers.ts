import { VehicleType } from '@prisma/client';

export interface VehicleMeta {
  vehicleType: VehicleType;
  label: string;
  capacityLabel: string;
  stickerSize: '6x6' | '12x12';
}

const VEHICLE_META_MAP: Record<VehicleType, Omit<VehicleMeta, 'vehicleType'>> = {
  BIKE:               { label: 'Two Wheeler / Bike',         capacityLabel: '30 kg',    stickerSize: '6x6' },
  THREE_WHEELER:      { label: '3-Wheeler Auto / Ape',       capacityLabel: '500 kg',   stickerSize: '6x6' },
  MAHINDRA_JEETO:     { label: 'Mahindra Jeeto',             capacityLabel: '600 kg',   stickerSize: '6x6' },
  TATA_ACE:           { label: 'Tata Ace / Chota Hathi',     capacityLabel: '750 kg',   stickerSize: '6x6' },
  MINI_OPEN_PICKUP:   { label: 'Mini Open Pickup',           capacityLabel: '750 kg',   stickerSize: '6x6' },
  MINI_CLOSED_VAN:    { label: 'Mini Closed Van',            capacityLabel: '750 kg',   stickerSize: '6x6' },
  ASHOK_LEYLAND_DOST: { label: 'Ashok Leyland Dost',         capacityLabel: '1.0 Ton',  stickerSize: '6x6' },
  BOLERO_PICKUP:      { label: 'Mahindra Bolero Pickup',     capacityLabel: '1.3 Ton',  stickerSize: '6x6' },
  TATA_INTRA:         { label: 'Tata Intra V10 / V30',       capacityLabel: '1.5 Ton',  stickerSize: '6x6' },
  MINI_TRUCK:         { label: 'Mini Truck / 8ft Pickup',    capacityLabel: '1.5 Ton',  stickerSize: '6x6' },
  LCV_BOX_TRUCK:      { label: 'LCV Box Truck (12ft)',       capacityLabel: '2.5 Ton',  stickerSize: '12x12' },
  TRUCK_14FT:         { label: '14ft Eicher Open/Closed',    capacityLabel: '4.5 Ton',  stickerSize: '12x12' },
  TRUCK_14FT_OPEN:    { label: '14ft Eicher Open Body',      capacityLabel: '4.5 Ton',  stickerSize: '12x12' },
  TRUCK_14FT_CLOSED:  { label: '14ft Closed Container',      capacityLabel: '4.5 Ton',  stickerSize: '12x12' },
  TRUCK_17FT:         { label: '17ft Commercial Truck',      capacityLabel: '7.0 Ton',  stickerSize: '12x12' },
  TRUCK_17FT_CLOSED:  { label: '17ft Closed Container',      capacityLabel: '7.0 Ton',  stickerSize: '12x12' },
  TRUCK_19FT:         { label: '19ft Single Axle Truck',     capacityLabel: '8.5 Ton',  stickerSize: '12x12' },
  TRUCK_20FT:         { label: '20ft Multi-Axle Container',  capacityLabel: '10 Ton',   stickerSize: '12x12' },
  TRUCK_22FT_OPEN:    { label: '22ft Open Taurus Truck',     capacityLabel: '15 Ton',   stickerSize: '12x12' },
  TRUCK_22FT_CLOSED:  { label: '22ft Closed Container',      capacityLabel: '15 Ton',   stickerSize: '12x12' },
  TRUCK_24FT_OPEN:    { label: '24ft Open Body Truck',       capacityLabel: '18 Ton',   stickerSize: '12x12' },
  TRUCK_28FT_OPEN:    { label: '28ft Heavy Carrier',         capacityLabel: '21 Ton',   stickerSize: '12x12' },
  TRUCK_30FT_OPEN:    { label: '30ft Heavy Carrier',         capacityLabel: '25 Ton',   stickerSize: '12x12' },
  TRUCK_32FT_OPEN:    { label: '32ft Multi-Axle Open',       capacityLabel: '18 Ton',   stickerSize: '12x12' },
  CONTAINER_32FT:     { label: '32ft Container (SXL / MXL)', capacityLabel: '18 Ton',   stickerSize: '12x12' },
  TRAILER_40FT_SEMI:  { label: '40ft High Bed Semi-Trailer', capacityLabel: '35 Ton',   stickerSize: '12x12' },
  TRAILER_40FT_FLATBED:{ label: '40ft Low/Flatbed Trailer',  capacityLabel: '40 Ton',   stickerSize: '12x12' },
};

/**
 * Parse a human label or enum string into a Prisma VehicleType + display metadata.
 */
export function resolveVehicleMeta(rawVehicleType?: string | null): VehicleMeta {
  const raw = String(rawVehicleType || '').trim();
  const upper = raw.toUpperCase().replace(/[^A-Z0-9]+/g, '_');

  if (upper && upper in VEHICLE_META_MAP) {
    const vt = upper as VehicleType;
    return { vehicleType: vt, ...VEHICLE_META_MAP[vt] };
  }

  const lower = raw.toLowerCase();
  let matched: VehicleType = VehicleType.TATA_ACE;

  if (lower.includes('40') && lower.includes('flat')) matched = VehicleType.TRAILER_40FT_FLATBED;
  else if (lower.includes('40')) matched = VehicleType.TRAILER_40FT_SEMI;
  else if (lower.includes('32') && lower.includes('open')) matched = VehicleType.TRUCK_32FT_OPEN;
  else if (lower.includes('32')) matched = VehicleType.CONTAINER_32FT;
  else if (lower.includes('30')) matched = VehicleType.TRUCK_30FT_OPEN;
  else if (lower.includes('28')) matched = VehicleType.TRUCK_28FT_OPEN;
  else if (lower.includes('24')) matched = VehicleType.TRUCK_24FT_OPEN;
  else if (lower.includes('22') && lower.includes('close')) matched = VehicleType.TRUCK_22FT_CLOSED;
  else if (lower.includes('22')) matched = VehicleType.TRUCK_22FT_OPEN;
  else if (lower.includes('20')) matched = VehicleType.TRUCK_20FT;
  else if (lower.includes('19')) matched = VehicleType.TRUCK_19FT;
  else if (lower.includes('17') && lower.includes('close')) matched = VehicleType.TRUCK_17FT_CLOSED;
  else if (lower.includes('17')) matched = VehicleType.TRUCK_17FT;
  else if (lower.includes('14') && lower.includes('close')) matched = VehicleType.TRUCK_14FT_CLOSED;
  else if (lower.includes('14')) matched = VehicleType.TRUCK_14FT_OPEN;
  else if (lower.includes('12') || lower.includes('lcv')) matched = VehicleType.LCV_BOX_TRUCK;
  else if (lower.includes('bolero')) matched = VehicleType.BOLERO_PICKUP;
  else if (lower.includes('dost')) matched = VehicleType.ASHOK_LEYLAND_DOST;
  else if (lower.includes('intra')) matched = VehicleType.TATA_INTRA;
  else if (lower.includes('jeeto')) matched = VehicleType.MAHINDRA_JEETO;
  else if (lower.includes('3-wheeler') || lower.includes('three') || lower.includes('ape')) matched = VehicleType.THREE_WHEELER;
  else if (lower.includes('bike') || lower.includes('two wheeler')) matched = VehicleType.BIKE;
  else if (lower.includes('closed van')) matched = VehicleType.MINI_CLOSED_VAN;
  else if (lower.includes('open pickup')) matched = VehicleType.MINI_OPEN_PICKUP;
  else if (lower.includes('ace') || lower.includes('mini')) matched = VehicleType.TATA_ACE;

  return { vehicleType: matched, ...VEHICLE_META_MAP[matched] };
}

/**
 * Format registration number into clean URL/poster slug like "KA03-7482" or "JK06C-7856".
 */
export function buildBaseTruckSlug(vehicleNumber?: string | null, phone?: string | null): string {
  const alnum = String(vehicleNumber || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

  if (alnum.length >= 6) {
    const head = alnum.slice(0, alnum.length - 4);
    const tail = alnum.slice(-4);
    return `${head}-${tail}`;
  }
  if (alnum.length >= 3) {
    return alnum;
  }
  const phoneDigits = String(phone || '').replace(/\D/g, '').slice(-4) || String(Math.floor(1000 + Math.random() * 9000));
  return `TRK-${phoneDigits}`;
}

export interface RegionalInstruction {
  langCode: string;
  langName: string;
  title: string;
  body: string;
}

const REGIONAL_INSTRUCTIONS: Record<string, RegionalInstruction> = {
  en: {
    langCode: 'en',
    langName: 'English',
    title: 'Stick this QR Poster on the back of your truck',
    body: 'Download the PDF or Image and place it on your truck. Anyone who scans it sees your truck details, operating routes, and can book you directly with 0% commission.',
  },
  hi: {
    langCode: 'hi',
    langName: 'हिंदी (Hindi)',
    title: 'यह QR पोस्टर अपने ट्रक के पीछे लगाएं',
    body: 'PDF या इमेज डाउनलोड करके अपने ट्रक के पीछे चिपकाएं। कोई भी इसे स्कैन करके आपके ट्रक का विवरण, रूट और काम देख सकता है और बिना कमीशन सीधे बुकिंग कर सकता है।',
  },
  bn: {
    langCode: 'bn',
    langName: 'বাংলা (Bengali)',
    title: 'এই QR পোস্টারটি আপনার ট্রাকের পেছনে লাগান',
    body: 'PDF বা ছবি ডাউনলোড করে আপনার গাড়িতে লাগান। যে কেউ এটি স্ক্যান করে সরাসরি আপনার ট্রাকের বিবরণ, রুট ও কাজ দেখতে পারবে এবং ০% কমিশনে সরাসরি বুক করতে পারবে।',
  },
  kn: {
    langCode: 'kn',
    langName: 'ಕನ್ನಡ (Kannada)',
    title: 'ಈ QR ಪೋಸ್ಟರ್ ಅನ್ನು ನಿಮ್ಮ ಟ್ರಕ್ ಹಿಂದೆ ಅಂಟಿಸಿ',
    body: 'PDF ಅಥವಾ ಚಿತ್ರವನ್ನು ಡೌನ್‌ಲೋಡ್ ಮಾಡಿ ನಿಮ್ಮ ಟ್ರಕ್ ಮೇಲೆ ಅಂಟಿಸಿ. ಯಾರಾದರೂ ಸ್ಕ್ಯಾನ್ ಮಾಡಿದರೆ ನಿಮ್ಮ ಟ್ರಕ್ ವಿವರ, ರೂಟ್‌ಗಳು ಮತ್ತು ಕೆಲಸವನ್ನು ನೋಡಿ 0% ಕಮಿಷನ್‌ನಲ್ಲಿ ನೇರವಾಗಿ ಬುಕ್ ಮಾಡಬಹುದು.',
  },
  mr: {
    langCode: 'mr',
    langName: 'मराठी (Marathi)',
    title: 'हे QR पोस्टर तुमच्या ट्रकच्या मागे लावा',
    body: 'PDF किंवा फोटो डाउनलोड करून तुमच्या ट्रकवर लावा. कोणीही हा QR स्कॅन केल्यास त्यांना तुमच्या ट्रकची माहिती, मार्ग आणि काम दिसेल आणि ते 0% कमिशनवर थेट बुकिंग करू शकतील.',
  },
  ta: {
    langCode: 'ta',
    langName: 'தமிழ் (Tamil)',
    title: 'இந்த QR போஸ்டரை உங்கள் லாரியின் பின்புறம் ஒட்டவும்',
    body: 'PDF அல்லது படத்தை பதிவிறக்கம் செய்து உங்கள் வாகனத்தில் ஒட்டவும். இதை ஸ்கேன் செய்பவர்கள் உங்கள் லாரி விவரம் மற்றும் வழித்தடங்களைப் பார்த்து 0% கமிஷனில் நேரடியாக முன்பதிவு செய்யலாம்.',
  },
  te: {
    langCode: 'te',
    langName: 'తెలుగు (Telugu)',
    title: 'ఈ QR పోస్టర్‌ను మీ ట్రక్ వెనుక అంటించండి',
    body: 'PDF లేదా చిత్రాన్ని డౌన్‌లోడ్ చేసి మీ ట్రక్‌పై అంటించండి. ఎవరైనా స్కాన్ చేస్తే మీ ట్రక్ వివరాలు, రూట్లు చూసి 0% కమిషన్‌తో నేరుగా బుక్ చేసుకోవచ్చు.',
  },
  gu: {
    langCode: 'gu',
    langName: 'ગુજરાતી (Gujarati)',
    title: 'આ QR પોસ્ટર તમારી ટ્રકની પાછળ લગાવો',
    body: 'PDF અથવા ફોટો ડાઉનલોડ કરીને તમારી ટ્રક પર લગાવો. કોઈપણ વ્યક્તિ સ્કેન કરીને તમારી ટ્રકની વિગતો અને રૂટ જોઈ શકશે અને 0% કમિશન વિના સીધું બુકિંગ કરી શકશે.',
  },
  pa: {
    langCode: 'pa',
    langName: 'ਪੰਜਾਬੀ (Punjabi)',
    title: 'ਇਹ QR ਪੋਸਟਰ ਆਪਣੇ ਟਰੱਕ ਦੇ ਪਿੱਛੇ ਲਗਾਓ',
    body: 'PDF ਜਾਂ ਫੋਟੋ ਡਾਊਨਲੋਡ ਕਰਕੇ ਆਪਣੇ ਟਰੱਕ ਤੇ ਲਗਾਓ। ਕੋਈ ਵੀ ਇਸ ਨੂੰ ਸਕੈਨ ਕਰਕੇ ਤੁਹਾਡੇ ਟਰੱਕ ਦੀ ਜਾਣਕਾਰੀ ਅਤੇ ਰੂਟ ਦੇਖ ਸਕਦਾ ਹੈ ਅਤੇ ਬਿਨਾਂ ਕਮਿਸ਼ਨ ਸਿੱਧੀ ਬੁਕਿੰਗ ਕਰ ਸਕਦਾ ਹੈ।',
  },
  ml: {
    langCode: 'ml',
    langName: 'മലയാളം (Malayalam)',
    title: 'ഈ QR പോസ്റ്റർ നിങ്ങളുടെ ട്രക്കിന്റെ പിൻഭാഗത്ത് ഒട്ടിക്കുക',
    body: 'PDF അല്ലെങ്കിൽ ചിത്രം ഡൗൺലോഡ് ചെയ്ത് വാഹനത്തിൽ ഒട്ടിക്കുക. ആരെങ്കിലും സ്കാൻ ചെയ്താൽ നിങ്ങളുടെ ട്രക്ക് വിവരങ്ങളും റൂട്ടുകളും കണ്ട് 0% കമ്മീഷനിൽ നേരിട്ട് ബുക്ക് ചെയ്യാം.',
  },
  or: {
    langCode: 'or',
    langName: 'ଓଡ଼ିଆ (Odia)',
    title: 'ଏହି QR ପୋଷ୍ଟର ଆପଣଙ୍କ ଟ୍ରକ୍ ପଛରେ ଲଗାନ୍ତୁ',
    body: 'PDF କିମ୍ବା ଫଟୋ ଡାଉନଲୋଡ୍ କରି ଟ୍ରକ୍‌ରେ ଲଗାନ୍ତୁ। କେହି ସ୍କାନ୍ କଲେ ଆପଣଙ୍କ ଟ୍ରକ୍ ବିବରଣୀ ଓ ରୁଟ୍ ଦେଖି 0% କମିଶନରେ ସିଧାସଳଖ ବୁକ୍ କରିପାରିବେ।',
  },
};

export function detectRegionalLanguageCode(city?: string | null, state?: string | null): string {
  const haystack = `${city || ''} ${state || ''}`.toLowerCase();

  if (/bengaluru|bangalore|mysuru|mysore|mangaluru|mangalore|hubballi|hubli|belagavi|belgaum|tumakuru|tumkur|shivamogga|shimoga|davanagere|ballari|bellary|karnataka/.test(haystack)) return 'kn';
  if (/kolkata|howrah|barrackpore|barasat|dankuni|durgapur|asansol|siliguri|haldia|kharagpur|malda|24 parganas|nadia|hooghly|bardhaman|burdwan|bankura|murshidabad|midnapore|medinipur|jalpaiguri|krishnanagar|cooch behar|birbhum|purulia|serampore|uluberia|sankrail|west bengal|\bwb\b/.test(haystack)) return 'bn';
  if (/mumbai|pune|nagpur|nashik|thane|aurangabad|chhatrapati sambhajinagar|kolhapur|solapur|navi mumbai|bhiwandi|palghar|satara|sangli|maharashtra/.test(haystack)) return 'mr';
  if (/chennai|coimbatore|madurai|trichy|tiruchirappalli|salem|hosur|tiruppur|erode|vellore|thoothukudi|tamil nadu/.test(haystack)) return 'ta';
  if (/hyderabad|secunderabad|warangal|vijayawada|visakhapatnam|vizag|tirupati|guntur|nellore|rajahmundry|kakinada|telangana|andhra/.test(haystack)) return 'te';
  if (/ahmedabad|surat|vadodara|rajkot|jamnagar|bhavnagar|vapi|ankleshwar|gandhidham|morbi|gujarat/.test(haystack)) return 'gu';
  if (/ludhiana|amritsar|jalandhar|patiala|bathinda|mohali|chandigarh|punjab/.test(haystack)) return 'pa';
  if (/kochi|cochin|trivandrum|thiruvananthapuram|kozhikode|thrissur|kollam|kerala/.test(haystack)) return 'ml';
  if (/bhubaneswar|cuttack|rourkela|puri|sambalpur|paradeep|berhampur|odisha|orissa/.test(haystack)) return 'or';
  return 'hi';
}

function withGuideAliases(item: RegionalInstruction) {
  return {
    ...item,
    code: item.langCode,
    name: item.langName,
    headline: item.title,
    description: item.body,
  };
}

export function getBilingualPosterGuidance(city?: string | null, state?: string | null, explicitLang?: string | null) {
  const detectedCode = explicitLang && REGIONAL_INSTRUCTIONS[explicitLang]
    ? explicitLang
    : detectRegionalLanguageCode(city, state);
  const en = withGuideAliases(REGIONAL_INSTRUCTIONS.en);
  const regional = withGuideAliases(REGIONAL_INSTRUCTIONS[detectedCode] || REGIONAL_INSTRUCTIONS.hi);
  return {
    detectedLangCode: detectedCode,
    preferredLang: detectedCode,
    english: en,
    en,
    regional,
    allLanguages: Object.values(REGIONAL_INSTRUCTIONS).map(withGuideAliases),
  };
}
