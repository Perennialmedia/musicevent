// =====================================================================
//  Settings for this site. Fill these in once (see README.md).
// =====================================================================
export const CONFIG = {
  // Supabase → Project Settings → API (or "Connect"): Project URL and the
  // public "anon" / "publishable" key. This key is meant to be public;
  // the database rules in supabase/schema.sql protect the data.
  SUPABASE_URL: 'https://YOUR-PROJECT-REF.supabase.co',
  SUPABASE_ANON_KEY: 'YOUR-SUPABASE-ANON-OR-PUBLISHABLE-KEY',

  // The public link guests open (used for the QR code and Share button).
  // Leave empty to use the address the site is served from.
  PUBLIC_URL: '',

  // Song search (Apple iTunes Search API: free, no key needed).
  // Country store to search: 'IN' gives the best Bollywood / Indian results.
  SEARCH_COUNTRY: 'IN',

  // Client
  CLIENT: {
    name: 'Ichi Coffee Co.',
    instagram: '', // e.g. 'https://www.instagram.com/ichicoffee/' (leave empty to hide)
    website: '',
  },

  // Agency credit shown on the guest page, stage screen and poster
  AGENCY: {
    name: 'Perennial Media',
    services: ['Content creation', 'Social media', 'Performance marketing', 'Web development'],
    website: '', // e.g. 'https://perennialmedia.in' (leave empty to hide the button)
    instagram: '',
    contactText: 'Want an experience like this for your brand?',
  },
};
