// =====================================================================
//  Settings for this site. Fill these in once (see README.md).
// =====================================================================
export const CONFIG = {
  // Supabase → Project Settings → API (or "Connect"): Project URL and the
  // public "anon" / "publishable" key. This key is meant to be public;
  // the database rules in supabase/schema.sql protect the data.
  SUPABASE_URL: 'https://iqcjxcnjbqzdjslaefrh.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_JnABke02YUEAqudbFPS1bg_W_I8zRfS',

  // The manager signs in with a password only. Behind the scenes it uses
  // this one Supabase user (create it under Authentication → Users with
  // this exact email; no email is ever sent to it).
  MANAGER_EMAIL: 'manager@perennialfilms.in',

  // The organizer console (organizer.html) signs in with this account, which
  // has its own password and can only send/read organizer messages. Create
  // the user with this exact email under Authentication → Users.
  // (The manager's password also opens the organizer console.)
  ORGANIZER_EMAIL: 'organizer@perennialfilms.in',

  // The public link guests open (used for the QR code and Share button).
  // Leave empty to use the address the site is served from.
  PUBLIC_URL: '',

  // Song search (Apple iTunes Search API: free, no key needed).
  // Country store to search: 'IN' gives the best Bollywood / Indian results.
  SEARCH_COUNTRY: 'IN',

  // Tonight's venue (shown as "Live at …")
  CLIENT: {
    name: 'Ichi Coffee Co.',
    instagram: '', // e.g. 'https://www.instagram.com/ichicoffee/' (leave empty to hide)
    website: '',
  },

  // Perennial Media: the host and maker of this portal
  AGENCY: {
    name: 'Perennial Media',
    services: ['Content creation', 'Social media', 'Performance marketing', 'Web development'],
    website: 'https://perennialfilms.in',
    instagram: 'https://www.instagram.com/perennialfilms.in/',
    contactText: 'Want an experience like this for your brand?',
  },
};
